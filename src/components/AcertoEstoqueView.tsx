import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eraser, Loader2, PackageCheck, Printer } from 'lucide-react';
import { acertarEstoque, fetchContagem, fetchFiltros, fetchProdutosEstoque, ItemContagem, limparContagem, ProdutoEstoque, salvarContagem } from '../services/api';
import { formatDateTimeBR, formatQtd } from '../utils/formatters';
import { imprimirContagem } from '../utils/imprimirContagem';
import { lerSessao } from '../utils/session';
import { useRefreshDaTela } from '@/components/LayoutApp';
import { ListaCrm } from '@/components/ListaCrm';
import { INPUT_CLASS } from '@/components/FormCrm';
import { AvisoErro } from '@/components/AvisoErro';
import { Modal } from './Modal';
import { NumberField } from './NumberField';
import { Toggle } from './Toggle';

/** Contagem por referência, com a quantidade no valor canônico do campo ("12", "1.250") */
type Item = Omit<ItemContagem, 'contada'> & { contada: string };
type Contagem = Record<number, Item>;

// A contagem fica na base do ERP (ESP_ACE_CONTAGEM), a mesma para todos os terminais: cada produto é gravado
// logo depois de digitado, e a contagem dos outros terminais chega a cada 15 s.
const ESPERA_GRAVAR = 600;
/** Espera o fim da digitação na busca antes de pedir ao servidor */
const ESPERA_BUSCA = 400;
const INTERVALO_ATUALIZAR = 15000;

const paraMapa = (lista: ItemContagem[]): Contagem => Object.fromEntries(lista.map((i) => [i.idRef, { ...i, contada: String(i.contada) }]));
const novoItem = (idRef: number): Item => ({ idRef, contada: '', usuario: '', contadaEm: null, situacao: 'C', antes: 0, depois: 0, acertadoEm: null, erro: '' });

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Classe como aparece na lista do filtro: "COD - NOME" */
const textoClasse = (c: { codigo: string; nome: string }) => [c.codigo, c.nome].filter(Boolean).join(' - ');
const BOTAO = 'h-[34px] px-3 text-xs font-semibold rounded-md flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed';

/** Enter e seta para baixo vão para o Contado da linha seguinte; seta para cima, para o da anterior */
function navegar(e: React.KeyboardEvent<HTMLDivElement>) {
  const passo = e.key === 'Enter' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (!passo) return;
  e.preventDefault();
  const campos = Array.from(e.currentTarget.closest('table')?.querySelectorAll<HTMLInputElement>('[data-contada] input') ?? []);
  campos[campos.indexOf(e.target as HTMLInputElement) + passo]?.focus();
}

export const AcertoEstoqueView: React.FC = () => {
  const [produtos, setProdutos] = useState<ProdutoEstoque[]>([]);
  /** Há mais produtos com estes filtros do que os que vieram (limite) */
  const [limitado, setLimitado] = useState(false);
  /** Quantas linhas trazer: '1000', '2000', '5000' ou 'tudo' */
  const [limite, setLimite] = useState('2000');
  const [carregando, setCarregando] = useState(true);
  const [busca, setBusca] = useState('');
  const [listas, setListas] = useState<{ marcas: string[]; classes: { codigo: string; nome: string }[] }>({ marcas: [], classes: [] });
  /** Muda para recarregar a lista com os mesmos filtros */
  const [recarga, setRecarga] = useState(0);
  const [contagem, setContagem] = useState<Contagem>({});
  /** "Só contados": as referências fixadas ao ligar (apagar uma contagem não faz a linha sumir enquanto digita) */
  const [soContados, setSoContados] = useState<Set<number> | null>(null);
  const [marca, setMarca] = useState('');
  const [classe, setClasse] = useState('');
  const [inativos, setInativos] = useState(false);
  const [comEstoque, setComEstoque] = useState(false);
  const [progresso, setProgresso] = useState<{ feitos: number; total: number } | null>(null);
  const [confirmar, setConfirmar] = useState<'acertar' | 'limpar' | null>(null);
  const [erro, setErro] = useState('');
  const [sucesso, setSucesso] = useState('');

  /** Gravações esperando o fim da digitação, e as que estão indo para a base (uma de cada vez por produto) */
  const agendados = useRef(new Map<number, { timer: number; valor: string; descricao: string }>());
  const gravando = useRef(new Map<number, Promise<void>>());
  const acertando = useRef(false);

  const gravar = useCallback((idRef: number, valor: string, descricao: string) => {
    agendados.current.delete(idRef);
    const pr: Promise<void> = (gravando.current.get(idRef) ?? Promise.resolve())
      .then(() => salvarContagem(idRef, valor === '' ? null : Number(valor)))
      .then((r) => {
        if (r.usuario === undefined || agendados.current.has(idRef)) return;
        setContagem((c) => (c[idRef] ? { ...c, [idRef]: { ...c[idRef], usuario: r.usuario!, contadaEm: r.contadaEm ?? null } } : c));
      })
      .catch((err) => setErro(`A contagem de "${descricao}" não foi gravada: ${err.message}`))
      .finally(() => {
        if (gravando.current.get(idRef) === pr) gravando.current.delete(idRef);
      });
    gravando.current.set(idRef, pr);
  }, []);

  /** Grava já o que ainda está esperando o fim da digitação */
  const gravarPendentes = async () => {
    for (const [idRef, a] of agendados.current) {
      clearTimeout(a.timer);
      gravar(idRef, a.valor, a.descricao);
    }
    await Promise.all(gravando.current.values());
  };

  /** Traz a contagem da base; o que este terminal ainda está gravando vale mais que o que veio de lá */
  const atualizarContagem = useCallback(async () => {
    const fresco = paraMapa(await fetchContagem());
    setContagem((local) => {
      const n = { ...fresco };
      for (const id of [...agendados.current.keys(), ...gravando.current.keys()]) {
        if (local[id]) n[id] = local[id];
        else delete n[id];
      }
      return n;
    });
    return fresco;
  }, []);

  // Os produtos vêm do servidor já filtrados (no máximo o limite escolhido); a busca espera o fim da digitação
  const contados = !!soContados;
  const ultimoPedido = useRef(0);
  useEffect(() => {
    const n = ++ultimoPedido.current;
    setCarregando(true);
    const t = setTimeout(() => {
      fetchProdutosEstoque({ limite, busca: busca.trim(), marca, classe, inativos, comEstoque, contados })
        .then((r) => {
          if (n !== ultimoPedido.current) return;
          setProdutos(r.produtos);
          setLimitado(r.limitado);
        })
        .catch((err) => n === ultimoPedido.current && setErro(err.message || 'Erro ao carregar os produtos.'))
        .finally(() => n === ultimoPedido.current && setCarregando(false));
    }, ESPERA_BUSCA);
    return () => clearTimeout(t);
  }, [limite, busca, marca, classe, inativos, comEstoque, contados, recarga]);

  const carregar = useCallback(() => {
    setRecarga((r) => r + 1);
    atualizarContagem().catch((err) => setErro(`A contagem não foi carregada: ${err.message}`));
    fetchFiltros()
      .then(setListas)
      .catch((err) => setErro(`As marcas e classes não foram carregadas: ${err.message}`));
  }, [atualizarContagem]);
  useEffect(() => carregar(), [carregar]);
  useRefreshDaTela(() => !progresso && carregar());

  useEffect(() => {
    const t = setInterval(() => {
      if (!document.hidden && !acertando.current) atualizarContagem().catch(() => {});
    }, INTERVALO_ATUALIZAR);
    return () => clearInterval(t);
  }, [atualizarContagem]);

  const contar = (p: ProdutoEstoque, valor: string) => {
    setContagem((c) => {
      const n = { ...c };
      if (valor === '') delete n[p.idRef];
      else n[p.idRef] = { ...(c[p.idRef] ?? novoItem(p.idRef)), contada: valor, situacao: 'C', erro: '' };
      return n;
    });
    const a = agendados.current.get(p.idRef);
    if (a) clearTimeout(a.timer);
    const descricao = p.referencia ? `${p.descricao} (ref. ${p.referencia})` : p.descricao;
    agendados.current.set(p.idRef, { valor, descricao, timer: window.setTimeout(() => gravar(p.idRef, valor, descricao), ESPERA_GRAVAR) });
  };

  // O acerto vale para toda a contagem gravada, não só para os produtos que estão na lista
  const pendentes = useMemo(() => Object.values(contagem).filter((c) => c.situacao !== 'A'), [contagem]);
  // Os outros filtros já vêm aplicados do servidor; "Só contados" fica nas referências fixadas ao ligar
  const linhas = useMemo(() => (soContados ? produtos.filter((p) => soContados.has(p.idRef)) : produtos), [produtos, soContados]);
  const filtrando = !!(marca || classe || comEstoque || soContados || busca.trim());

  /** Folha de contagem com o que está na lista (filtros, busca e ordem da tela) */
  const imprimir = (lista: ProdutoEstoque[], busca: string) => {
    const s = lerSessao();
    const c = listas.classes.find((x) => x.codigo === classe);
    const filtros = [
      marca && `Marca: ${marca}`,
      classe && `Classe: ${c ? textoClasse(c) : classe}`,
      busca.trim() && `Busca: "${busca.trim()}"`,
      soContados && 'Só contados',
      comEstoque && 'Somente com estoque',
      inativos && 'Com os inativos',
    ].filter(Boolean) as string[];
    imprimirContagem(lista, s?.empresa.fantasia || s?.empresa.nome || '', filtros);
  };
  const qtdContados = Object.keys(contagem).length;

  /** Um produto por vez, como no BM-Scan, pela contagem gravada na base; quem falhar fica para tentar de novo */
  const acertar = async () => {
    setConfirmar(null);
    acertando.current = true;
    setProgresso({ feitos: 0, total: pendentes.length });
    try {
      await gravarPendentes();
      const fresco = await atualizarContagem();
      const itens = Object.values(fresco).filter((c) => c.situacao !== 'A');
      let alterados = 0;
      let iguais = 0;
      let falhas = 0;
      for (const [i, p] of itens.entries()) {
        setProgresso({ feitos: i, total: itens.length });
        try {
          const r = await acertarEstoque(p.idRef);
          if (r.alterado) alterados++;
          else iguais++;
          if (r.aviso) setErro(r.aviso);
          setContagem((c) => (c[p.idRef] ? { ...c, [p.idRef]: { ...c[p.idRef], situacao: 'A', antes: r.de, depois: r.para, erro: '' } } : c));
          if (r.reserva !== undefined) {
            const reserva = r.reserva;
            setProdutos((l) => l.map((x) => (x.idRef === p.idRef ? { ...x, estoque: r.para, reserva, disponivel: r3(r.para - reserva) } : x)));
          }
        } catch (err: any) {
          falhas++;
          const msg = err.message || 'Erro ao acertar o estoque.';
          setContagem((c) => (c[p.idRef] ? { ...c, [p.idRef]: { ...c[p.idRef], situacao: 'E', erro: msg } } : c));
        }
      }
      // Mostra os que passaram pelo acerto, com o estoque lido de novo da base
      setSoContados(new Set(itens.map((p) => p.idRef)));
      setRecarga((r) => r + 1);
      if (alterados + iguais) setSucesso(`Acerto concluído: ${alterados} produto(s) acertado(s)${iguais ? `, ${iguais} já estava(m) certo(s)` : ''}.`);
      if (falhas) setErro(`${falhas} produto(s) não foram acertados (veja a coluna Situação). A contagem deles continua gravada.`);
    } catch (err: any) {
      setErro(err.message || 'Erro ao acertar o estoque.');
    } finally {
      setProgresso(null);
      acertando.current = false;
      atualizarContagem().catch(() => {});
    }
  };

  const limpar = async () => {
    setConfirmar(null);
    for (const a of agendados.current.values()) clearTimeout(a.timer);
    agendados.current.clear();
    try {
      await Promise.all(gravando.current.values());
      const r = await limparContagem();
      setContagem({});
      setSoContados(null);
      setSucesso(`Contagem apagada: ${r.apagados} produto(s).`);
    } catch (err: any) {
      setErro(err.message || 'Erro ao apagar a contagem.');
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0">
      <ListaCrm
        className="flex-1 min-w-0"
        id="acerto-produtos"
        linhas={linhas}
        carregando={carregando}
        chave={(p) => p.idRef}
        onBusca={setBusca}
        filtros={
          <>
            <select value={marca} onChange={(e) => setMarca(e.target.value)} title="Mostrar só os produtos desta marca" className={`${INPUT_CLASS} !w-48 cursor-pointer whitespace-nowrap overflow-hidden`}>
              <option value="">Todas as marcas</option>
              {listas.marcas.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <select value={classe} onChange={(e) => setClasse(e.target.value)} title="Mostrar só os produtos desta classe" className={`${INPUT_CLASS} !w-64 cursor-pointer whitespace-nowrap overflow-hidden`}>
              <option value="">Todas as classes</option>
              {listas.classes.map((c) => (
                <option key={c.codigo} value={c.codigo}>{textoClasse(c)}</option>
              ))}
            </select>
            <select value={limite} onChange={(e) => setLimite(e.target.value)} title="Quantos produtos trazer: quanto mais linhas, mais demora para carregar" className={`${INPUT_CLASS} !w-32 cursor-pointer whitespace-nowrap`}>
              {['1000', '2000', '5000'].map((n) => (
                <option key={n} value={n}>{Number(n).toLocaleString('pt-BR')} linhas</option>
              ))}
              <option value="tudo">Tudo</option>
            </select>
            <Toggle
              size="sm"
              checked={!!soContados}
              onChange={(v) => setSoContados(v ? new Set(Object.keys(contagem).map(Number)) : null)}
              label={<span className="text-[11px] text-stone-500 whitespace-nowrap">Só contados</span>}
              title="Mostrar só os produtos com quantidade contada"
            />
            <Toggle
              size="sm"
              checked={comEstoque}
              onChange={setComEstoque}
              label={<span className="text-[11px] text-stone-500 whitespace-nowrap">Somente com estoque</span>}
              title="Mostrar só os produtos com estoque diferente de zero (positivo ou negativo)"
            />
            <Toggle
              size="sm"
              checked={inativos}
              onChange={setInativos}
              label={<span className="text-[11px] text-stone-500 whitespace-nowrap">Exibir inativos</span>}
              title="Mostrar também os produtos e as referências inativos"
            />
          </>
        }
        barraExtra={({ linhas: lista, busca }) => (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => imprimir(lista, busca)}
              disabled={!lista.length}
              title="Imprimir a folha de contagem dos produtos da lista, com espaço para anotar a quantidade contada"
              className={`${BOTAO} border border-stone-200 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800`}
            >
              <Printer className="w-3.5 h-3.5" /> Imprimir
            </button>
            <button
              type="button"
              onClick={() => setConfirmar('limpar')}
              disabled={!qtdContados || !!progresso}
              title="Apagar toda a contagem, de todos os terminais (o estoque não muda)"
              className={`${BOTAO} border border-stone-200 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800`}
            >
              <Eraser className="w-3.5 h-3.5" /> Limpar contagem
            </button>
            <button
              type="button"
              onClick={() => setConfirmar('acertar')}
              disabled={!pendentes.length || !!progresso}
              title="Acertar o estoque de todos os produtos contados e ainda não acertados, inclusive os que não estão na lista"
              className={`${BOTAO} text-white bg-marca-600 hover:bg-marca-700 active:bg-marca-800 shadow-sm`}
            >
              {progresso ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Acertando {progresso.feitos + 1} de {progresso.total}…
                </>
              ) : (
                <>
                  <PackageCheck className="w-3.5 h-3.5" /> Acertar Estoque ({pendentes.length})
                </>
              )}
            </button>
            {limitado && (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 whitespace-nowrap" title="A quantidade de linhas fica no filtro ao lado da classe">
                Mostrando os {Number(limite).toLocaleString('pt-BR')} primeiros: use a busca, os filtros ou traga mais linhas.
              </span>
            )}
          </div>
        )}
        vazio={filtrando ? 'Nenhum produto com estes filtros.' : 'Nenhum produto com estoque nesta empresa.'}
        colunas={[
          { key: 'id', label: 'Código', alinhar: 'numero', largura: 80 },
          { key: 'referencia', label: 'Referência', largura: 110 },
          { key: 'classe', label: 'Classe', largura: 80 },
          { key: 'nomeClasse', label: 'Nome da classe', largura: 180 },
          {
            key: 'descricao',
            label: 'Descrição do produto',
            largura: 320,
            render: (p) => (
              <span className={p.ativo ? undefined : 'text-stone-400 dark:text-stone-500'}>
                {p.descricao}
                {p.descricaoRef && <span className="text-stone-400 dark:text-stone-500"> · {p.descricaoRef}</span>}
                {!p.ativo && <span className="ml-1.5 px-1 py-px rounded bg-stone-200 dark:bg-stone-700 text-[9px] font-semibold text-stone-500 dark:text-stone-300">INATIVO</span>}
              </span>
            ),
          },
          { key: 'marca', label: 'Marca', largura: 120 },
          { key: 'un', label: 'Un', alinhar: 'centro', largura: 50, render: (p) => p.un || '–' },
          { key: 'estoque', label: 'Estoque', alinhar: 'numero', largura: 90, render: (p) => formatQtd(p.estoque) },
          { key: 'reserva', label: 'Reservado', alinhar: 'numero', largura: 90, render: (p) => (p.reserva ? formatQtd(p.reserva) : <span className="text-stone-300 dark:text-stone-600">0</span>) },
          { key: 'disponivel', label: 'Disponível', alinhar: 'numero', largura: 90, render: (p) => formatQtd(p.disponivel) },
          {
            key: 'contada',
            label: 'Contado',
            alinhar: 'numero',
            largura: 110,
            render: (p) => (
              <div className="celula-campo" data-contada onKeyDown={navegar}>
                <NumberField
                  scale={p.casas}
                  value={contagem[p.idRef]?.contada ?? ''}
                  onChange={(v) => contar(p, v)}
                  disabled={!!progresso}
                  placeholder=""
                  className={`${INPUT_CLASS} !py-0`}
                />
              </div>
            ),
          },
          {
            key: 'diferenca',
            label: 'Diferença',
            alinhar: 'numero',
            largura: 90,
            render: (p) => {
              const c = contagem[p.idRef];
              if (!c) return null;
              const d = r3(Number(c.contada) - p.disponivel);
              const cor = d > 0 ? 'text-emerald-700 dark:text-emerald-400' : d < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-stone-400';
              return <span className={`font-semibold ${cor}`}>{d > 0 ? '+' : ''}{formatQtd(d)}</span>;
            },
          },
          {
            key: 'situacao',
            label: 'Situação',
            largura: 220,
            render: (p) => {
              const c = contagem[p.idRef];
              if (!c) return null;
              const quem = c.usuario ? `Contado por ${c.usuario}${c.contadaEm ? ` em ${formatDateTimeBR(c.contadaEm)}` : ''}` : undefined;
              if (c.situacao === 'A') {
                return (
                  <span className="font-semibold text-emerald-700 dark:text-emerald-400" title={c.acertadoEm ? `Acertado em ${formatDateTimeBR(c.acertadoEm)}` : 'Acertado'} data-dica-desc={quem}>
                    {c.antes === c.depois ? 'Já estava certo' : `Acertado: ${formatQtd(c.antes)} → ${formatQtd(c.depois)}`}
                  </span>
                );
              }
              if (c.situacao === 'E') {
                return (
                  <span className="font-semibold text-rose-600 dark:text-rose-400" title={c.erro} data-dica-desc={quem}>
                    Erro: {c.erro}
                  </span>
                );
              }
              return (
                <span className="text-amber-600 dark:text-amber-400" title={quem}>
                  Contado{c.usuario && <span className="text-stone-400 dark:text-stone-500 text-[11px]"> · {c.usuario}</span>}
                </span>
              );
            },
          },
        ]}
      />

      <Modal
        isOpen={confirmar !== null}
        onClose={() => setConfirmar(null)}
        size="sm"
        title={confirmar === 'acertar' ? 'Acertar estoque' : 'Limpar contagem'}
        footer={
          <>
            <button type="button" onClick={() => setConfirmar(null)} className={`${BOTAO} border border-stone-200 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800`}>
              Cancelar
            </button>
            {confirmar === 'acertar' ? (
              <button type="button" onClick={acertar} autoFocus className={`${BOTAO} text-white bg-marca-600 hover:bg-marca-700 shadow-sm`}>
                <PackageCheck className="w-3.5 h-3.5" /> Acertar Estoque
              </button>
            ) : (
              <button type="button" onClick={limpar} className={`${BOTAO} text-white bg-rose-600 hover:bg-rose-700 shadow-sm`}>
                <Eraser className="w-3.5 h-3.5" /> Limpar
              </button>
            )}
          </>
        }
      >
        {confirmar === 'acertar' ? (
          <p className="text-sm text-stone-700 dark:text-stone-300">
            Acertar o estoque de <strong>{pendentes.length}</strong> produto(s) pela quantidade contada? Para cada um, o cardex recebe o
            lançamento que zera o saldo e o da quantidade contada mais a reservada, e o estoque da empresa é atualizado.
          </p>
        ) : (
          <p className="text-sm text-stone-700 dark:text-stone-300">
            Apagar a contagem de <strong>{qtdContados}</strong> produto(s), inclusive os já acertados, em todos os terminais? O estoque não é
            alterado.
          </p>
        )}
      </Modal>

      {erro && <AvisoErro mensagem={erro} onFechar={() => setErro('')} />}
      {sucesso && <AvisoErro mensagem={sucesso} tom="sucesso" onFechar={() => setSucesso('')} />}
    </div>
  );
};
