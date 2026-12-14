import { Router, Request, Response } from 'express';
import { consultar, consultarComLimite, consultarUm, executar, hojeISO, agoraISO, BmapiError, Linha, sqlListaInteiros } from './bmapi.js';
import { config } from './config.js';

/**
 * Acerto de estoque em grupo, com o mesmo lançamento do BM-Scan (ajusteEstoque), produto a produto:
 *  - Uma linha por referência: PRODUTOSPRINCIPAL → PRODUTOSREFERENCIA (todas; o cliente pode usar várias por produto)
 *    → PRODUTOSREFEMPRESA (estoque e reservas da empresa). Contagem, estoque e acerto são todos pela referência.
 *  - O saldo real é o do PRODUTOSCARDEX (entradas − saídas); PRODUTOSREFEMPRESA.ESTOQUE é só o espelho dele.
 *    Nunca ler o saldo do ESTOQUEQTDADE da última linha: fica NULL até o Delphi recalcular o cardex.
 *  - A contagem física não inclui as unidades reservadas (DAV, OS, PV, EF): o estoque gravado é contada + reserva.
 *  - Lançamentos: um que zera o saldo atual (tipo invertido) e um que leva de 0 ao novo estoque, os dois com
 *    os valores (custos e preços) repetidos do último lançamento com custo médio, sem recálculo. Depois confere no
 *    cardex o que foi gravado e o saldo final; só então atualiza PRODUTOSREFEMPRESA.ESTOQUE.
 */

const HISTORICO = 'AJUSTE DE ESTOQUE (CONTAGEM)';
/** Contagem gravada na base do ERP, vista por todos os terminais (sql/001_contagem.sql) */
const CONTAGEM = 'ESP_ACE_CONTAGEM';
const TAM_LOTE = 2000;
/** Máximo de linhas da lista; acima disso, a tela pede para filtrar */
const LIMITE = 2000;
const MAX_LOTES = 10;
/** Unidades contadas com 3 casas decimais (e os produtos de balança); as demais, em inteiros */
// ponytail: lista fixa de unidades; ler do cadastro de unidades se aparecer outra fracionada
const UN_FRACIONADA = new Set(['KG', 'G', 'GR', 'M', 'MT', 'MTS', 'M2', 'M3', 'L', 'LT', 'ML']);

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (v: unknown) => Number(v) || 0;
const reservaDe = (r: Linha) => r3(num(r.resv_dav) + num(r.resv_os) + num(r.resv_pv) + num(r.resv_ef));

/** Saldo do cardex da referência na empresa: soma das entradas menos a das saídas */
async function saldoCardex(params: { ref: number; emp: number }): Promise<number> {
  const rows = await consultar(
    `SELECT tipomov, SUM(qtdade) AS soma FROM produtoscardex
      WHERE id_referencia = :ref AND id_empresa = :emp
      GROUP BY tipomov`,
    params,
  );
  let saldo = 0;
  for (const r of rows) {
    const tipo = String(r.tipomov ?? '').trim();
    if (tipo === 'E') saldo += num(r.soma);
    else if (tipo === 'S') saldo -= num(r.soma);
  }
  return r3(saldo);
}

/** Lê todas as linhas de uma consulta em lotes pela chave (:ult), porque a bmAPI corta cada consulta no maxRows */
async function lerEmLotes(sql: string, params: Record<string, any>, chave: string): Promise<Linha[]> {
  const lista: Linha[] = [];
  for (let ult = 0; ; ) {
    const { rows, truncated } = await consultarComLimite(sql, { ...params, ult });
    lista.push(...rows);
    if (!rows.length || (rows.length < TAM_LOTE && !truncated)) return lista;
    ult = Number(rows[rows.length - 1][chave]);
  }
}

/** IN com muitos IDs, em partes de 1.000: cada parte cabe no maxRows do servidor (5.000 por padrão) */
async function consultarPorIds(sql: (lista: string) => string, ids: number[], params: Record<string, any> = {}): Promise<Linha[]> {
  const res: Linha[] = [];
  for (let i = 0; i < ids.length; i += 1000) res.push(...(await consultar(sql(sqlListaInteiros(ids.slice(i, i + 1000))), params)));
  return res;
}

const erroDe = (err: any) => String(err?.message || err || 'Erro desconhecido.');

/**
 * Acerta o estoque de uma referência pela quantidade contada (sem as reservas). Devolve o estoque anterior
 * e o novo; alterado = false quando já estava certo.
 */
async function acertarRef(p: { ref: number; emp: number }, contada: number) {
  // Estoque e reservas lidos agora: a contagem pode ter levado horas desde que a lista foi carregada
  const atual = await consultarUm(
    `SELECT ESTOQUE estoque, RESV_DAV resv_dav, RESV_OS resv_os, RESV_PV resv_pv, RESV_EF resv_ef
       FROM PRODUTOSREFEMPRESA WHERE ID_EMPRESA = :emp AND ID_REF = :ref`,
    p,
  );
  if (!atual) throw new BmapiError('Produto sem estoque cadastrado nesta empresa.', 404);
  const estoque = r3(num(atual.estoque));
  const reserva = reservaDe(atual);
  const novo = r3(contada + reserva);

  const saldo = await saldoCardex(p);
  const movimentos: { tipo: 'E' | 'S'; qtd: number; saldo: number }[] = [];
  if (novo !== saldo) {
    // 1) zera o saldo atual; 2) leva de 0 ao novo estoque
    if (saldo !== 0) movimentos.push({ tipo: saldo > 0 ? 'S' : 'E', qtd: Math.abs(saldo), saldo: 0 });
    if (novo !== 0) movimentos.push({ tipo: novo > 0 ? 'E' : 'S', qtd: Math.abs(novo), saldo: novo });
  }
  // Cardex certo e espelho certo: nada a fazer. Só o espelho errado: regrava só o ESTOQUE.
  if (!movimentos.length && novo === estoque) return { alterado: false, de: estoque, para: novo, reserva, conferido: true };

  let conferido = true;
  if (movimentos.length) {
    // Valores repetidos do último lançamento com custo médio: os lançamentos que o Delphi ainda não
    // recalculou (notas, NFC-e) ficam com o custo vazio, que viraria 0. Sem nenhum, o último lançamento.
    const origem = (filtro: string) =>
      consultarUm(
        `SELECT id, data, valorunit, valortotal, customedio, ct_unit, ct_total, ct_medio, estoquevalor, ct_saldo
           FROM produtoscardex WHERE id_referencia = :ref AND id_empresa = :emp${filtro}
          ORDER BY data DESC, id DESC TOP 1`,
        p,
      );
    const [comCusto, maior] = await Promise.all([
      origem(' AND customedio > 0'),
      // só as linhas depois desta podem ser as nossas, na conferência
      consultarUm('SELECT id FROM produtoscardex WHERE id_referencia = :ref AND id_empresa = :emp ORDER BY id DESC TOP 1', p),
    ]);
    const ultimo = comCusto ?? (await origem(''));
    const maxId = num(maior?.id);
    const valores = {
      valorunit: num(ultimo?.valorunit),
      valortotal: num(ultimo?.valortotal),
      customedio: num(ultimo?.customedio),
      estoquevalor: num(ultimo?.estoquevalor),
      ctunit: num(ultimo?.ct_unit),
      cttotal: num(ultimo?.ct_total),
      ctmedio: num(ultimo?.ct_medio),
      ctsaldo: num(ultimo?.ct_saldo),
    };
    const data = hojeISO();
    const dhEvento = agoraISO();

    // Uma falha não interrompe a conferência: a linha pode ter sido gravada com a resposta perdida
    let erroGravar = '';
    for (const m of movimentos) {
      try {
        await executar(
          `INSERT INTO produtoscardex
             (dh_evento, id_empresa, id_referencia, documento, data, historico, tipomov,
              qtdade, estoqueqtdade, valorunit, valortotal, customedio, estoquevalor,
              ct_unit, ct_total, ct_medio, ct_saldo, atcusto, correcaoapontamento)
           VALUES
             (:dhevento, :emp, :ref, '', :data, :historico, :tipomov,
              :qtdade, :estoqueqtdade, :valorunit, :valortotal, :customedio, :estoquevalor,
              :ctunit, :cttotal, :ctmedio, :ctsaldo, 'N', 'S')`,
          { ...p, dhevento: dhEvento, data, historico: HISTORICO, tipomov: m.tipo, qtdade: m.qtd, estoqueqtdade: m.saldo, ...valores },
        );
      } catch (err: any) {
        erroGravar = err?.message || 'Falha ao lançar no cardex.';
        break;
      }
    }

    // Conferência: o que está de fato no cardex depois de gravar
    let gravados: Linha[] | null = null;
    try {
      gravados = await consultar(
        `SELECT id, tipomov, qtdade FROM produtoscardex
          WHERE id_referencia = :ref AND id_empresa = :emp AND id > :maxid AND historico = '${HISTORICO}'
          ORDER BY id TOP 10`,
        { ...p, maxid: maxId },
      );
    } catch {
      if (erroGravar) throw new BmapiError(erroGravar);
      conferido = false;
    }
    if (gravados) {
      const faltando = movimentos.filter((m) => {
        const i = gravados!.findIndex((r) => String(r.tipomov ?? '').trim() === m.tipo && Math.abs(num(r.qtdade) - m.qtd) < 0.0005);
        if (i < 0) return true;
        gravados!.splice(i, 1);
        return false;
      });
      if (faltando.length) {
        const lista = faltando.map((m) => `${m.tipo === 'E' ? 'entrada' : 'saída'} de ${m.qtd}`).join(' e ');
        throw new BmapiError(
          `Cardex incompleto: gravou ${movimentos.length - faltando.length} de ${movimentos.length} lançamentos (faltou ${lista}). ` +
            `O estoque NÃO foi atualizado.${erroGravar ? ` Erro: ${erroGravar}` : ''}`,
        );
      }
      const saldoFinal = await saldoCardex(p);
      if (saldoFinal !== novo) {
        throw new BmapiError(
          `Saldo do cardex ficou em ${saldoFinal} e o esperado era ${novo}. O estoque NÃO foi atualizado. Confira o cardex do produto.`,
        );
      }
    }
  }

  await executar('UPDATE PRODUTOSREFEMPRESA SET ESTOQUE = :estoque, DATA_ESTOQUE = :data WHERE ID_EMPRESA = :emp AND ID_REF = :ref', {
    ...p,
    estoque: novo,
    data: hojeISO(),
  });
  return { alterado: true, de: estoque, para: novo, reserva, conferido };
}

export function createEstoqueRouter() {
  const router = Router();

  /**
   * GET /api/estoque/produtos?busca=&marca=&classe=&inativos=1&comEstoque=1&contados=1&limite= : até `limite`
   * referências (1000, 2000, 5000 ou tudo; padrão LIMITE),
   * em ordem de descrição, já filtradas aqui: ler a tabela toda levava quase 1 min num servidor remoto (Retensul).
   * Sem JOIN (no DBISAM remoto levava minutos): os produtos vêm em lotes pela descrição (ORDER BY só DESCRICAO, que
   * usa o índice; com ", ID" ia de 1 s para 10 s) e cada lote busca as referências e o estoque pelo ID. A referência
   * com ATIVO = 'N' é inativa (só com inativos=1); outros valores ("1", "2"… no Retensul) contam como ativa.
   * "Com estoque" e "contados" partem das referências (poucas) e restringem os produtos por IN, em vez de varrer
   * a tabela. Lê mais lotes enquanto faltar linha (produto sem referência ou sem estoque na empresa), até MAX_LOTES.
   * limitado = há mais produtos além dos que vieram.
   */
  router.get('/estoque/produtos', async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const emp = config.idEmpresa;
      // limite escolhido na tela: 1000, 2000, 5000 ou tudo; os lotes ficam em até TAM_LOTE (abaixo do maxRows)
      const limite = q.limite === 'tudo' ? Infinity : [1000, 2000, 5000].includes(Number(q.limite)) ? Number(q.limite) : LIMITE;
      const tamLote = Math.min(limite, TAM_LOTE);
      const maxLotes = limite === Infinity ? Infinity : MAX_LOTES * Math.ceil(limite / tamLote);
      const conds: string[] = [];
      const params: Record<string, any> = {};
      // Com os inativos também, a condição continua citando o ATIVO: assim o DBISAM usa o índice dele. Sem ela, a
      // busca percorria a tabela pela ordem da descrição (Retensul: 41 s contra 3 s).
      conds.push(q.inativos === '1' ? "(ATIVO = 'S' OR ATIVO <> 'S' OR ATIVO IS NULL)" : "ATIVO = 'S'");
      // Referência inativa filtrada aqui, não no SQL: o OR no ATIVO deixava a consulta das referências 4x mais lenta
      const refOk = (r: Linha) => q.inativos === '1' || String(r.ativo_ref ?? '').trim() !== 'N';
      const COLS_REF = 'ID id, ID_PRODUTO id_produto, REFERENCIA referencia, EAN ean, DESCRICAO descricao_ref, ATIVO ativo_ref';
      if (q.marca) {
        conds.push('MARCA = :marca');
        params.marca = q.marca;
      }
      if (q.classe) {
        // a classe escolhida e as filhas dela ("068" traz também "068.009")
        conds.push('(CLASSE = :classe OR CLASSE LIKE :subclasse)');
        params.classe = q.classe;
        params.subclasse = `${q.classe}.%`;
      }
      const busca = String(q.busca || '').trim().toUpperCase();
      if (busca) {
        params.busca = `%${busca}%`;
        params.cod = Number(busca);
        // também pelo código da referência e pelo EAN (como no BM-Scan)
        // ponytail: até 1.000 produtos achados pela referência; busca curta demais cai no aviso de limite
        const porRef = await consultar(`SELECT ID_PRODUTO id_produto FROM PRODUTOSREFERENCIA WHERE UPPER(REFERENCIA) LIKE :busca OR EAN = :ean TOP 1000`, {
          busca: params.busca,
          ean: busca,
        });
        const ids = [...new Set(porRef.map((r) => Number(r.id_produto)))];
        conds.push(
          `(UPPER(DESCRICAO) LIKE :busca OR UPPER(MARCA) LIKE :busca${/^\d{1,9}$/.test(busca) ? ' OR ID = :cod' : ''}${ids.length ? ` OR ID IN (${sqlListaInteiros(ids)})` : ''})`,
        );
      }
      const classes = consultar('SELECT CLASSE classe, DESCRICAO descricao FROM PRODUTOSCLASSE');
      classes.catch(() => {});

      // Referências permitidas pelos toggles (null = todas)
      let permitidas: Set<number> | null = null;
      const restringir = (refs: Linha[]) => {
        const ids = refs.map((r) => Number(r.id_ref));
        permitidas = new Set(permitidas ? ids.filter((id) => permitidas!.has(id)) : ids);
      };
      if (q.contados === '1') restringir(await lerEmLotes(`SELECT ID id, ID_REF id_ref FROM ${CONTAGEM} WHERE ID_EMPRESA = :emp AND ID > :ult ORDER BY id TOP ${TAM_LOTE}`, { emp }, 'id'));
      if (q.comEstoque === '1') restringir(await lerEmLotes(`SELECT ID_REF id_ref FROM PRODUTOSREFEMPRESA WHERE ID_EMPRESA = :emp AND ESTOQUE <> 0 AND ID_REF > :ult ORDER BY id_ref TOP ${TAM_LOTE}`, { emp }, 'id_ref'));
      let refsPermitidas: Linha[] | null = null;
      if (permitidas) {
        refsPermitidas = (await consultarPorIds((l) => `SELECT ${COLS_REF} FROM PRODUTOSREFERENCIA WHERE ID IN (${l})`, [...(permitidas as Set<number>)])).filter(refOk);
        // ponytail: um IN só com todos os produtos (a consulta tem TOP, não corta no maxRows); 9 mil IDs na base local ok
        conds.push(`ID IN (${sqlListaInteiros([...new Set(refsPermitidas.map((r) => r.id_produto))])})`);
      }

      const lista: Linha[] = [];
      const vistos = new Set<number>();
      let ult: string | null = null;
      let cheio = false;
      for (let lote = 0; lote < maxLotes && lista.length < limite; lote++) {
        // Continua da última descrição lida (>=, pulando os produtos já vistos: descrições repetidas)
        const where = [...conds, ...(ult !== null ? ['DESCRICAO >= :ud'] : [])];
        const lidos = await consultar(
          `SELECT ID id, DESCRICAO descricao, MARCA marca, CLASSE classe, UNVENDA un, ATIVO ativo, BALANCA balanca
             FROM PRODUTOSPRINCIPAL ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY DESCRICAO TOP ${tamLote}`,
          { ...params, ud: ult ?? '' },
        );
        cheio = lidos.length === tamLote;
        const prods = lidos.filter((a) => !vistos.has(Number(a.id)));
        if (!prods.length) break;
        for (const a of prods) vistos.add(Number(a.id));
        ult = String(lidos[lidos.length - 1].descricao ?? '');
        const ids = new Set(prods.map((a) => Number(a.id)));
        const refs = refsPermitidas
          ? refsPermitidas.filter((r) => ids.has(Number(r.id_produto)))
          : (await consultarPorIds((l) => `SELECT ${COLS_REF} FROM PRODUTOSREFERENCIA WHERE ID_PRODUTO IN (${l})`, [...ids])).filter(refOk);
        const estoques = new Map(
          (
            await consultarPorIds(
              (l) => `SELECT ID_REF id_ref, ESTOQUE estoque, RESV_DAV resv_dav, RESV_OS resv_os, RESV_PV resv_pv, RESV_EF resv_ef
                 FROM PRODUTOSREFEMPRESA WHERE ID_EMPRESA = :emp AND ID_REF IN (${l})`,
              refs.map((r) => Number(r.id)),
              { emp },
            )
          ).map((e) => [Number(e.id_ref), e]),
        );
        // mesmo resultado do JOIN: produto → cada referência → estoque da empresa
        const porProduto = new Map<number, Linha[]>();
        for (const r of refs) porProduto.set(Number(r.id_produto), [...(porProduto.get(Number(r.id_produto)) ?? []), r]);
        for (const a of prods) {
          for (const r of porProduto.get(Number(a.id)) ?? []) {
            const e = estoques.get(Number(r.id));
            if (e) lista.push({ ...a, ...e, referencia: r.referencia, ean: r.ean, descricao_ref: r.descricao_ref, ativo_ref: r.ativo_ref });
          }
        }
        if (!cheio) break;
      }
      const descClasse = new Map((await classes).map((r) => [String(r.classe || '').trim(), String(r.descricao || '').trim()]));
      res.json({
        limitado: lista.length > limite || cheio,
        produtos: lista
          .slice(0, limite)
          .map((r) => {
            const un = String(r.un || '').trim().toUpperCase();
            const classe = String(r.classe || '').trim();
            const estoque = r3(num(r.estoque));
            const reserva = reservaDe(r);
            return {
              idRef: Number(r.id_ref),
              id: Number(r.id),
              descricao: String(r.descricao || '').trim(),
              referencia: String(r.referencia || '').trim(),
              ean: String(r.ean || '').trim(),
              descricaoRef: String(r.descricao_ref || '').trim(),
              marca: String(r.marca || '').trim(),
              classe,
              nomeClasse: descClasse.get(classe) || '',
              un,
              ativo: String(r.ativo || '').trim() === 'S' && String(r.ativo_ref || '').trim() !== 'N',
              estoque,
              reserva,
              disponivel: r3(estoque - reserva),
              casas: String(r.balanca || '').trim() === 'S' || UN_FRACIONADA.has(un) || !Number.isInteger(estoque) ? 3 : 0,
            };
          })
          .sort((a, b) => a.descricao.localeCompare(b.descricao, 'pt-BR') || a.referencia.localeCompare(b.referencia, 'pt-BR', { numeric: true })),
      });
    } catch (err: any) {
      res.status(err?.status || 500).json({ error: err.message });
    }
  });

  /** GET /api/estoque/filtros : as marcas e as classes do cadastro, para as listas dos filtros */
  router.get('/estoque/filtros', async (_req: Request, res: Response) => {
    try {
      const [marcas, classes] = await Promise.all([
        consultar('SELECT MARCA marca FROM PRODUTOSMARCAS'),
        consultar('SELECT CLASSE classe, DESCRICAO descricao FROM PRODUTOSCLASSE'),
      ]);
      const pt = (a: string, b: string) => a.localeCompare(b, 'pt-BR');
      res.json({
        marcas: [...new Set(marcas.map((r) => String(r.marca || '').trim()).filter(Boolean))].sort(pt),
        classes: classes
          .map((r) => ({ codigo: String(r.classe || '').trim(), nome: String(r.descricao || '').trim() }))
          .filter((c) => c.codigo)
          .sort((a, b) => pt(a.codigo, b.codigo)),
      });
    } catch (err: any) {
      res.status(err?.status || 500).json({ error: err.message });
    }
  });

  /** GET /api/estoque/contagem : a contagem da empresa, gravada por todos os terminais */
  router.get('/estoque/contagem', async (_req: Request, res: Response) => {
    try {
      const rows = await lerEmLotes(
        `SELECT ID id, ID_REF id_ref, CONTADA contada, USUARIO usuario, CONTADA_EM contada_em, SITUACAO situacao,
                ESTOQUE_ANTES antes, ESTOQUE_DEPOIS depois, ACERTADO_EM acertado_em, ERRO erro
           FROM ${CONTAGEM} WHERE ID_EMPRESA = :emp AND ID > :ult ORDER BY id TOP ${TAM_LOTE}`,
        { emp: config.idEmpresa },
        'id',
      );
      res.json(
        rows.map((r) => ({
          idRef: Number(r.id_ref),
          contada: r3(num(r.contada)),
          usuario: String(r.usuario || '').trim(),
          contadaEm: r.contada_em || null,
          situacao: String(r.situacao || 'C').trim(),
          antes: r3(num(r.antes)),
          depois: r3(num(r.depois)),
          acertadoEm: r.acertado_em || null,
          erro: String(r.erro || '').trim(),
        })),
      );
    } catch (err: any) {
      const semTabela = /não encontrada|does not exist|11010/i.test(erroDe(err));
      res.status(err?.status || 500).json({
        error: semTabela ? `A tabela ${CONTAGEM} não existe nesta base: rode o sql/001_contagem.sql do AcertoEstoque.` : erroDe(err),
      });
    }
  });

  /**
   * PUT /api/estoque/contagem/:idRef { contada } : grava a quantidade contada (volta a "contado", mesmo se já
   * foi acertado: é uma recontagem); contada null apaga a contagem do produto.
   */
  router.put('/estoque/contagem/:idRef', async (req: Request, res: Response) => {
    try {
      const ref = Number(req.params.idRef);
      const bruto = req.body?.contada;
      const contada = Number(bruto);
      if (!Number.isInteger(ref) || ref <= 0) throw new BmapiError('Referência do produto inválida.', 400);
      const p = { emp: config.idEmpresa, ref };
      if (bruto === null) {
        await executar(`DELETE FROM ${CONTAGEM} WHERE ID_EMPRESA = :emp AND ID_REF = :ref`, p);
        return res.json({ ok: true });
      }
      if (bruto === '' || bruto === undefined || !Number.isFinite(contada) || contada < 0) throw new BmapiError('Quantidade contada inválida.', 400);
      const q = { ...p, contada: r3(contada), usuario: (req.usuario?.nome || '').slice(0, 60), em: agoraISO() };
      const atualizar = () =>
        executar(
          `UPDATE ${CONTAGEM} SET CONTADA = :contada, USUARIO = :usuario, CONTADA_EM = :em, SITUACAO = 'C', ERRO = NULL
            WHERE ID_EMPRESA = :emp AND ID_REF = :ref`,
          q,
        );
      if (!(await atualizar())) {
        // Outro terminal pode ter inserido o mesmo produto agora (índice único): então atualiza
        await executar(
          `INSERT INTO ${CONTAGEM} (ID_EMPRESA, ID_REF, CONTADA, USUARIO, CONTADA_EM, SITUACAO)
           VALUES (:emp, :ref, :contada, :usuario, :em, 'C')`,
          q,
        ).catch(atualizar);
      }
      res.json({ usuario: q.usuario, contadaEm: q.em });
    } catch (err: any) {
      res.status(err?.status || 500).json({ error: err.message });
    }
  });

  /** DELETE /api/estoque/contagem : apaga a contagem inteira da empresa (todos os terminais); o estoque não muda */
  router.delete('/estoque/contagem', async (_req: Request, res: Response) => {
    try {
      res.json({ apagados: await executar(`DELETE FROM ${CONTAGEM} WHERE ID_EMPRESA = :emp`, { emp: config.idEmpresa }) });
    } catch (err: any) {
      res.status(err?.status || 500).json({ error: err.message });
    }
  });

  /**
   * POST /api/estoque/acertar/:idRef : acerta o produto pela contagem gravada e marca nela o resultado.
   * Produto já acertado não é acertado de novo (as vendas depois do acerto seriam desfeitas): só recontando.
   */
  router.post('/estoque/acertar/:idRef', async (req: Request, res: Response) => {
    const ref = Number(req.params.idRef);
    const p = { ref, emp: config.idEmpresa };
    let contou = false;
    try {
      if (!Number.isInteger(ref) || ref <= 0) throw new BmapiError('Referência do produto inválida.', 400);
      const linha = await consultarUm(
        `SELECT CONTADA contada, SITUACAO situacao, ESTOQUE_ANTES antes, ESTOQUE_DEPOIS depois
           FROM ${CONTAGEM} WHERE ID_EMPRESA = :emp AND ID_REF = :ref`,
        p,
      );
      if (!linha) throw new BmapiError('Este produto não tem mais contagem (outro terminal limpou a contagem?).', 404);
      contou = true;
      if (String(linha.situacao || '').trim() === 'A') {
        return res.json({ alterado: false, jaAcertado: true, de: r3(num(linha.antes)), para: r3(num(linha.depois)) });
      }
      const r = await acertarRef(p, r3(num(linha.contada)));
      contou = false; // daqui em diante o estoque já está acertado: não marcar erro
      // ponytail: se outro terminal recontar este produto durante o acerto (1 s), a recontagem fica como acertada
      let aviso = '';
      await executar(
        `UPDATE ${CONTAGEM} SET SITUACAO = 'A', ESTOQUE_ANTES = :de, ESTOQUE_DEPOIS = :para, ACERTADO_EM = :em, ERRO = NULL
          WHERE ID_EMPRESA = :emp AND ID_REF = :ref`,
        { ...p, de: r.de, para: r.para, em: agoraISO() },
      ).catch((e) => {
        aviso = `Estoque acertado, mas a contagem não foi marcada como acertada (${erroDe(e)}). Não acerte este produto de novo.`;
      });
      res.json({ ...r, aviso });
    } catch (err: any) {
      if (contou) {
        await executar(`UPDATE ${CONTAGEM} SET SITUACAO = 'E', ERRO = :erro WHERE ID_EMPRESA = :emp AND ID_REF = :ref`, {
          ...p,
          erro: erroDe(err).slice(0, 250),
        }).catch(() => {});
      }
      res.status(err?.status || 500).json({ error: erroDe(err) });
    }
  });

  return router;
}
