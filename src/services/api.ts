import { DbConnectionStatus, Usuario, Empresa, ServidorInfo } from '../types';

/**
 * O token de sessão acompanha toda requisição no header Authorization.
 * A chave da bmAPI fica só no servidor.
 */
let tokenAtual: string | null = null;
let aoExpirar: ((motivo: string) => void) | null = null;

export function setTokenSessao(token: string | null) {
  tokenAtual = token;
}

/** Chamado quando o servidor recusa a sessão (401), para voltar ao login */
export function onSessaoExpirada(fn: (motivo: string) => void) {
  aoExpirar = fn;
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  if (tokenAtual) h.Authorization = `Bearer ${tokenAtual}`;
  return h;
}

async function parseOrThrow(res: Response): Promise<any> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error || `Falha na requisição (HTTP ${res.status}).`;
    if (res.status === 401 && tokenAtual && aoExpirar) aoExpirar(msg);
    throw new Error(msg);
  }
  return data;
}

async function get<T = any>(url: string): Promise<T> {
  return parseOrThrow(await fetch(url, { headers: headers() }));
}

async function send<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  return parseOrThrow(
    await fetch(url, {
      method,
      headers: headers({ 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

// ------------------------------------------------------------
// Autenticação
// ------------------------------------------------------------
/** `token` é o X-API-Key do servidor do cliente, digitado no login */
export async function login(
  token: string,
  email: string,
  senha: string,
): Promise<{ token: string; usuario: Usuario; empresa: Empresa; servidor: ServidorInfo }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, email, senha }),
  });
  return parseOrThrow(res);
}

/** Confere o token e devolve a identificação do servidor (POST: token não vai na URL) */
export async function consultarServidor(token: string): Promise<{ numero: number; identificacao: string; connected: boolean; error?: string }> {
  const res = await fetch('/api/servidores/verificar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  return parseOrThrow(res);
}

export async function validarSessao(): Promise<{ usuario: Usuario; empresa: Empresa; servidor: ServidorInfo }> {
  return get('/api/auth/sessao');
}

export async function salvarMeusDados(dados: { email: string; paginaInicial: string; senha?: string; senhaConfirma?: string }): Promise<void> {
  await send('PUT', '/api/auth/meus-dados', dados);
}

// ------------------------------------------------------------
// Status da bmAPI
// ------------------------------------------------------------
export async function fetchDbStatus(): Promise<DbConnectionStatus> {
  return get('/api/db/status');
}


// ------------------------------------------------------------
// Acerto de estoque
// ------------------------------------------------------------
export interface ProdutoEstoque {
  /** PRODUTOSREFERENCIA.ID (a referência ativa): é por ela que o estoque é acertado */
  idRef: number;
  id: number;
  descricao: string;
  /** PRODUTOSREFERENCIA.REFERENCIA, EAN e DESCRICAO: o produto pode ter várias referências */
  referencia: string;
  ean: string;
  descricaoRef: string;
  marca: string;
  classe: string;
  nomeClasse: string;
  un: string;
  /** PRODUTOSPRINCIPAL.ATIVO = 'S' */
  ativo: boolean;
  estoque: number;
  /** DAV + OS + PV + EF: não entra na contagem física */
  reserva: number;
  disponivel: number;
  /** casas decimais da contagem: 3 nas unidades fracionadas, 0 nas demais */
  casas: number;
}

/** Filtros da lista, aplicados no servidor (que traz no máximo `limite` linhas; padrão 2.000) */
export interface FiltroProdutos {
  /** '1000', '2000', '5000' ou 'tudo' */
  limite?: string;
  busca?: string;
  marca?: string;
  classe?: string;
  inativos?: boolean;
  comEstoque?: boolean;
  contados?: boolean;
}

/** limitado = há mais produtos com estes filtros além dos que vieram */
export async function fetchProdutosEstoque(f: FiltroProdutos): Promise<{ produtos: ProdutoEstoque[]; limitado: boolean }> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) q.set(k, v === true ? '1' : String(v));
  return get(`/api/estoque/produtos?${q}`);
}

/** Marcas e classes do cadastro, para as listas dos filtros */
export async function fetchFiltros(): Promise<{ marcas: string[]; classes: { codigo: string; nome: string }[] }> {
  return get('/api/estoque/filtros');
}

/** Contagem gravada na base (ESP_ACE_CONTAGEM), a mesma em todos os terminais */
export interface ItemContagem {
  idRef: number;
  /** quantidade física, sem as reservas */
  contada: number;
  usuario: string;
  contadaEm: string | null;
  /** C contado (falta acertar), A acertado, E erro no acerto */
  situacao: 'C' | 'A' | 'E';
  antes: number;
  depois: number;
  acertadoEm: string | null;
  erro: string;
}

export async function fetchContagem(): Promise<ItemContagem[]> {
  return get('/api/estoque/contagem');
}

/** contada null apaga a contagem do produto */
export async function salvarContagem(idRef: number, contada: number | null): Promise<{ usuario?: string; contadaEm?: string }> {
  return send('PUT', `/api/estoque/contagem/${idRef}`, { contada });
}

export async function limparContagem(): Promise<{ apagados: number }> {
  return send('DELETE', '/api/estoque/contagem');
}

/** Acerta pela contagem gravada (o servidor soma a reserva); jaAcertado = outro terminal já acertou */
export async function acertarEstoque(
  idRef: number,
): Promise<{ alterado: boolean; jaAcertado?: boolean; de: number; para: number; reserva?: number; aviso?: string }> {
  return send('POST', `/api/estoque/acertar/${idRef}`);
}
