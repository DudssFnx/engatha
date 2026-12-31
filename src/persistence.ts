// Engatha — persistência opcional em PostgreSQL (Supabase).
//
// Desenho: a store continua em memória e síncrona; este módulo grava um
// SNAPSHOT do estado inteiro (store.serialize()) numa única linha jsonb
// da tabela `engatha_state` e restaura esse snapshot no boot
// (store.restore()). Sem banco relacional por entidade, sem mudar rotas
// nem regras de negócio — a troca é só "os dados sobrevivem ao restart".
//
// Ativação: só existe persistência quando a variável de ambiente
// DATABASE_URL está definida. Sem ela, initPersistence devolve null e o
// comportamento é o de sempre: memória pura, nada é gravado.
//
// Salvamento: o server.ts chama scheduleSave() num hook onResponse após
// cada requisição mutante /api/* com resposta 2xx. O salvamento é
// assíncrono, com debounce curto e serializado (ver startPump): a
// requisição NUNCA espera o banco e uma falha ao salvar só aparece no
// log — o serviço segue de pé em memória. No encerramento (SIGTERM), o
// server chama close(), que faz um último salvamento antes de sair.

import pg from "pg";
import type { EngathaStore, EngathaStateSnapshot } from "./store.js";

/** Linha única do snapshot na tabela engatha_state. */
const STATE_ID = 1;

/** Agrupa mutações em rajada (ex.: importar vários produtos) num save só. */
const DEBOUNCE_MS = 300;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS engatha_state (
  id integer PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

const LOAD_SQL = "SELECT data FROM engatha_state WHERE id = $1";

const SAVE_SQL = `
INSERT INTO engatha_state (id, data, updated_at)
VALUES ($1, $2::jsonb, now())
ON CONFLICT (id) DO UPDATE
SET data = EXCLUDED.data, updated_at = now()`;

/**
 * Configuração do pool. O Supabase (e o Postgres do Render) exige TLS:
 * para hosts não locais, ligamos SSL sem verificar a cadeia (o provedor
 * usa certificados que o Node não traz por padrão) — exceto se a própria
 * connection string pedir sslmode=disable.
 */
function poolConfig(connectionString: string): pg.PoolConfig {
  let host = "";
  try {
    host = new URL(connectionString).hostname;
  } catch {
    // connection string malformada: o erro aparece na conexão, pelo pg.
  }
  const isLocal =
    host === "localhost" || host === "127.0.0.1" || host === "::1";
  const noSsl = /sslmode=disable/.test(connectionString);
  return {
    connectionString,
    max: 3,
    ...(isLocal || noSsl ? {} : { ssl: { rejectUnauthorized: false } }),
  };
}

export class PostgresPersistence {
  readonly mode = "postgres" as const;

  private pool: pg.Pool;
  private timer: NodeJS.Timeout | null = null;
  private pumpPromise: Promise<void> | null = null;
  private dirty = false;
  private closed = false;

  constructor(
    private store: EngathaStore,
    databaseUrl: string,
  ) {
    this.pool = new pg.Pool(poolConfig(databaseUrl));
    // Erro de conexão ociosa não pode derrubar o processo.
    this.pool.on("error", (err) => {
      console.error("[engatha] erro no pool do Postgres:", err);
    });
  }

  /**
   * Boot: cria a tabela se não existir e, se já houver um snapshot,
   * restaura o estado na store. Devolve true quando restaurou algo.
   * Erro de conexão sobe para quem chamou (o boot falha rápido, em vez
   * de subir em memória fingindo que persiste).
   */
  async load(): Promise<boolean> {
    await this.pool.query(CREATE_TABLE_SQL);
    const res = await this.pool.query<{ data: EngathaStateSnapshot }>(
      LOAD_SQL,
      [STATE_ID],
    );
    const data = res.rows[0]?.data;
    if (data == null) return false;
    this.store.restore(data);
    return true;
  }

  /**
   * Agenda um salvamento do snapshot atual. Chamadas em rajada viram um
   * salvamento só (debounce); se um salvamento já estiver em andamento,
   * o estado é marcado sujo e a bomba salva de novo ao terminar — nunca
   * há dois salvamentos concorrentes.
   */
  scheduleSave(): void {
    if (this.closed) return;
    this.dirty = true;
    if (this.pumpPromise || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startPump();
    }, DEBOUNCE_MS);
    this.timer.unref();
  }

  /**
   * A "bomba": enquanto houver estado sujo, serializa e grava. Cada
   * escrita captura o estado no momento em que começa; mutações durante
   * a escrita marcam dirty de novo e geram outra volta. Falha ao gravar
   * é logada e engolida — quem chamou (requisição/hook) nunca vê erro.
   */
  private startPump(): void {
    if (this.pumpPromise) return;
    this.pumpPromise = (async () => {
      try {
        while (this.dirty && !this.closed) {
          this.dirty = false;
          try {
            const snapshot = JSON.stringify(this.store.serialize());
            await this.pool.query(SAVE_SQL, [STATE_ID, snapshot]);
          } catch (err) {
            console.error(
              "[engatha] falha ao salvar o estado no Postgres (segue em memória):",
              err,
            );
          }
        }
      } finally {
        this.pumpPromise = null;
      }
    })();
  }

  /**
   * Espera o salvamento pendente/em andamento terminar, salvando agora o
   * que estiver sujo. Usado no encerramento gracioso.
   */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dirty) this.startPump();
    if (this.pumpPromise) await this.pumpPromise;
  }

  /** Salvamento final + fecha o pool. Chamado no SIGTERM/SIGINT. */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
    await this.pool.end();
  }
}

/**
 * Ponto de entrada do boot: sem DATABASE_URL, devolve null (memória
 * pura). Com a variável, conecta, prepara a tabela e restaura o snapshot
 * ANTES de o servidor ouvir — quem chama decide o que fazer se conectar
 * falhar (o server.ts encerra o processo com erro claro no log).
 */
export async function initPersistence(
  store: EngathaStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PostgresPersistence | null> {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) return null;
  const persistence = new PostgresPersistence(store, databaseUrl);
  const restored = await persistence.load();
  console.log(
    restored
      ? "[engatha] persistência Postgres: estado restaurado do snapshot."
      : "[engatha] persistência Postgres: tabela pronta, nenhum snapshot anterior.",
  );
  return persistence;
}
