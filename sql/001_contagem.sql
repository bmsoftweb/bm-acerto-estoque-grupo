/* AcertoEstoque - tabela própria (DBISAM 4). Rodar uma vez na base da empresa (no MDBSYS, o arquivo inteiro).
   O resto do app usa as tabelas do ERP: PRODUTOSPRINCIPAL, PRODUTOSREFERENCIA, PRODUTOSCLASSE,
   PRODUTOSREFEMPRESA e PRODUTOSCARDEX. */

/* Contagem digitada no AcertoEstoque: uma linha por referência e empresa, a mesma para todos os terminais.
   Fica até alguém usar "Limpar contagem" no app. */
CREATE TABLE IF NOT EXISTS "ESP_ACE_CONTAGEM"
(
  "ID" AUTOINC,
  "ID_EMPRESA" INTEGER,
  "ID_REF" INTEGER,               /* PRODUTOSREFERENCIA.ID */
  "CONTADA" DECIMAL(15,4),        /* quantidade contada, sem as reservas */
  "USUARIO" VARCHAR(60),          /* quem digitou */
  "CONTADA_EM" TIMESTAMP,
  "SITUACAO" VARCHAR(1),          /* C contado (falta acertar), A acertado, E erro no acerto */
  "ESTOQUE_ANTES" DECIMAL(15,4),  /* PRODUTOSREFEMPRESA.ESTOQUE antes e depois do acerto */
  "ESTOQUE_DEPOIS" DECIMAL(15,4),
  "ACERTADO_EM" TIMESTAMP,
  "ERRO" VARCHAR(250),            /* mensagem quando SITUACAO = E */
  PRIMARY KEY ("ID") COMPRESS NONE
);

CREATE UNIQUE INDEX IF NOT EXISTS "IX_EMPRESA_REF" ON "ESP_ACE_CONTAGEM" ("ID_EMPRESA", "ID_REF");
