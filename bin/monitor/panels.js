/**
 * Painéis blessed do monitor.
 *
 * Cada factory retorna `{ box, update(data) }`:
 *   - `box`: o widget blessed para ser adicionado à screen
 *   - `update(data)`: função pura que recebe os dados específicos do painel e
 *     atualiza o conteúdo do box. NÃO faz screen.render() — quem orquestra
 *     é o monitor.js (1 render por ciclo de update, evita flicker).
 *
 * Por que tudo é "listtable" do blessed:
 *   - Mantém scroll, navegação por setas e seleção automaticamente.
 *   - Para "zoom" (Enter), basta dar focus no listtable e ampliar via z-index.
 *
 * Dados que cada painel espera ver:
 *   - campaigns: snapshot.campaigns (array)
 *   - agents:    snapshot.agents    (array)
 *   - calls:     snapshot.calls     ({ active, recentClosed })
 *   - pacing:    snapshot.campaigns (array — reaproveita a mesma lista, mostra fórmulas)
 */
const blessed = require("blessed");
const { humanDuration, ageSinceIso, stateTag, callStateTag, dndTag, truncate } = require("./format");

/**
 * Cria um listtable já com `rows` iniciais — CRÍTICO para evitar crash do blessed.
 *
 * DUAS armadilhas do blessed.listtable que precisamos contornar:
 *
 * 1. `rows` é obrigatório no construtor: ListTable força `shrink: true` internamente
 *    e cria um `_header` Box. Sem `rows`, `_clines` fica undefined e o primeiro
 *    `render()` crasha em `_getShrinkContent`.
 *
 * 2. `label` no construtor cria um Box interno SEM width/height, em modo `shrink`,
 *    cujo `_clines` também não é populado antes do primeiro render — mesmo crash.
 *    Solução: NÃO passar `label` no construtor; chamar `setLabel(...)` APÓS o
 *    primeiro `screen.render()`. O `attachLabel()` separado funciona via `defer()`.
 *
 * Por isso esta factory retorna `{ table, pendingLabel }` — o caller (screen.js)
 * vai chamar `table.setLabel(pendingLabel)` depois do primeiro render.
 */
function makeListTable({ label, top, left, width, height, initialRows }) {
  const table = blessed.listtable({
    top,
    left,
    width,
    height,
    border: { type: "line" },
    align: "left",
    pad: 1,
    keys: true,
    mouse: true,
    vi: true,
    interactive: true,
    tags: true,
    rows: initialRows,
    style: {
      header: { fg: "white", bold: true },
      cell:   { fg: "white", selected: { bg: "blue", fg: "white" } },
      border: { fg: "gray" },
      label:  { fg: "cyan" },
      focus:  { border: { fg: "yellow" }, label: { fg: "yellow", bold: true } },
    },
    scrollbar: {
      ch: " ",
      style: { bg: "gray" },
    },
  });
  // Anexa o label só DEPOIS que o screen renderizar pela primeira vez.
  // setLabel cria o sub-Box internamente, mas se chamado pós-render o blessed
  // já calculou _clines corretamente.
  table._pendingLabel = ` ${label} `;
  return table;
}

/**
 * Wrapper defensivo de setData:
 *  - garante que TODAS as células sejam string (blessed quebra com undefined/null)
 *  - se houver apenas o header (sem dados), adiciona uma linha "—" placeholder
 *  - evita o erro `Cannot read properties of undefined (reading 'length')` do _getShrinkContent
 */
function safeSetData(table, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const cleaned = rows.map((row) => row.map((cell) => (cell == null ? "—" : String(cell))));
  if (cleaned.length === 1) {
    // Só o header → cria linha vazia para o listtable ter "altura"
    const placeholder = cleaned[0].map(() => "—");
    cleaned.push(placeholder);
  }
  table.setData(cleaned);
}

// ─── Header ──────────────────────────────────────────────────────────────

function createHeader({ top, left, width, height }) {
  const box = blessed.box({
    top, left, width, height,
    tags: true,
    shrink: false,            // evita _getShrinkContent quando content ainda vazio
    style: { fg: "white" },
    content: " ",             // espaço, não string vazia — força _clines com 1 linha
  });
  function update(meta) {
    if (!meta) {
      box.setContent("{red-fg}{bold}ez-call-dialer monitor{/bold} — aguardando snapshot…{/red-fg}");
      return;
    }
    const dry = meta.dryRun ? "{yellow-fg}DRY_RUN{/yellow-fg}" : "{green-fg}REAL{/green-fg}";
    const age = ageSinceIso(meta.publishedAt);
    const ageStr = age != null ? `${humanDuration(age)} atrás` : "—";
    box.setContent(
      `{bold}${meta.serviceName}{/bold} monitor • tick #${meta.tickNumber} • ${dry} • ` +
      `publicado ${ageStr} • duração ${meta.tickDurationMs}ms`
    );
  }
  return { box, update };
}

// ─── Campanhas ───────────────────────────────────────────────────────────

function createCampaignsPanel(opts) {
  // Refill (Etapa 6.5): coluna "Queue" mostra `pendingBefore/low` (buffer vs watermark)
  // e "+E/-X" lista o que entrou (E) e o que esgotou (X) no último tick.
  const header = ["Campanha", "Fila", "Aggr", "Wait", "Pend", "Queue", "+E/-X", "Avail", "Src", "ToDial", "Dialed"];
  const placeholder = header.map(() => "—");
  const box = makeListTable({ ...opts, label: "Campanhas", initialRows: [header, placeholder] });
  function update(campaigns) {
    const rows = [header];
    for (const c of campaigns || []) {
      const r = c.refill;
      // Queue: pending/low quando o refill rodou; "—" quando o service não existe ou erro.
      let queue = "—";
      let refilled = "—";
      if (r && !r.error && !r.reason) {
        queue = `${r.pendingBefore ?? "?"}/${r.low ?? "?"}`;
        refilled = `+${r.refilled ?? 0}/-${r.exhausted ?? 0}`;
      } else if (r?.error) {
        queue = "ERR";
        refilled = "—";
      }
      rows.push([
        c.id,
        c.queueName,
        c.aggressiveness != null ? String(c.aggressiveness) : "—",
        String(c.waiting ?? 0),
        String(c.pendingDials ?? 0),
        queue,
        refilled,
        String(c.available ?? 0),
        c.availableSource || "—",
        String(c.toDial ?? 0),
        String(c.dialed ?? 0),
      ]);
    }
    safeSetData(box, rows);
  }
  return { box, update };
}

// ─── Agentes ─────────────────────────────────────────────────────────────

function createAgentsPanel(opts) {
  const header = ["Ramal", "Estado", "Há", "Fila(s)"];
  const placeholder = header.map(() => "—");
  const box = makeListTable({ ...opts, label: "Agentes", initialRows: [header, placeholder] });
  function update(agents) {
    const rows = [header];
    for (const a of agents || []) {
      const age = ageSinceIso(a.since);
      const dnd = dndTag(a.dnd);
      rows.push([
        a.extension,
        dnd ? `${stateTag(a.state)} ${dnd}` : stateTag(a.state),
        age != null ? humanDuration(age) : "—",
        (a.queues || []).join(",") || "—",
      ]);
    }
    safeSetData(box, rows);
  }
  return { box, update };
}

// ─── Chamadas ────────────────────────────────────────────────────────────

function createCallsPanel(opts) {
  // "Lead/Phone": qual lead/phone do mailing está sendo discado neste attempt — útil pra
  // ver o phone promotion (Etapa 6.5) em ação (mesmo lead aparece com phoneId diferente).
  const header = ["Attempt", "LinkedID", "Lead/Phone", "Agente", "Estado", "Talk", "Wrap", "Idade", "Campanha"];
  const placeholder = header.map(() => "—");
  const box = makeListTable({ ...opts, label: "Chamadas (ativas + últimas fechadas)", initialRows: [header, placeholder] });
  const fmtLeadPhone = (c) => `${c.leadId ?? "?"}/${c.phoneId ?? "?"}`;
  function update(calls) {
    const rows = [header];
    const active = calls?.active || [];
    const closed = calls?.recentClosed || [];

    for (const c of active) {
      rows.push([
        c.attemptId,
        truncate(c.linkedid, 18),
        fmtLeadPhone(c),
        c.agent || "—",
        callStateTag(c.state),
        c.talkSec != null ? humanDuration(c.talkSec) : "—",
        c.wrapSec != null ? humanDuration(c.wrapSec) : "—",
        humanDuration(c.ageSec),
        c.campaignId || "—",
      ]);
    }
    // Separador visual entre ativas e closed (linha "fantasma")
    if (active.length > 0 && closed.length > 0) {
      rows.push(["─".repeat(8), "─".repeat(18), "─".repeat(8), "─".repeat(6), "─".repeat(8), "─", "─", "─", "─".repeat(12)]);
    }
    for (const c of closed) {
      rows.push([
        c.attemptId,
        truncate(c.linkedid, 18),
        fmtLeadPhone(c),
        c.agent || "—",
        callStateTag(c.state),
        c.talkSec != null ? humanDuration(c.talkSec) : "—",
        c.wrapSec != null ? humanDuration(c.wrapSec) : "—",
        humanDuration(c.ageSec),
        c.campaignId || "—",
      ]);
    }
    safeSetData(box, rows);
  }
  return { box, update };
}

// ─── Pacing (fórmulas) ───────────────────────────────────────────────────

function createPacingPanel(opts) {
  // Mesmo motivo do listtable: passar `label` no construtor causa crash quando
  // o primeiro render tenta calcular shrink do sub-Box do label antes de ter _clines.
  const box = blessed.box({
    top: opts.top,
    left: opts.left,
    width: opts.width,
    height: opts.height,
    border: { type: "line" },
    tags: true,
    padding: { left: 1, right: 1 },
    style: {
      border: { fg: "gray" },
      label:  { fg: "cyan" },
      focus:  { border: { fg: "yellow" }, label: { fg: "yellow", bold: true } },
    },
    scrollable: true,
    alwaysScroll: true,
    keys: true,
    mouse: true,
    vi: true,
    content: " ",
  });
  box._pendingLabel = " Pacing (fórmula do último tick) ";
  function update(campaigns) {
    if (!campaigns || campaigns.length === 0) {
      box.setContent("{gray-fg}sem campanhas{/}");
      return;
    }
    const lines = [];
    for (const c of campaigns) {
      if (c.error) {
        lines.push(`{red-fg}${c.id}: ERRO ${c.error}{/}`);
        continue;
      }
      const formula = c.formula || `(sem fórmula registrada)`;
      lines.push(`{cyan-fg}${c.id}{/} → ${formula}`);
    }
    box.setContent(lines.join("\n"));
  }
  return { box, update };
}

// ─── Footer (atalhos) ────────────────────────────────────────────────────

function createFooter({ top, left, width, height }) {
  const box = blessed.box({
    top, left, width, height,
    tags: true,
    shrink: false,
    style: { fg: "gray" },
    content:
      "  {bold}Tab/←→{/bold}: navegar painéis  •  " +
      "{bold}↑↓{/bold}: rolar linhas  •  " +
      "{bold}Enter{/bold}: zoom (esc volta)  •  " +
      "{bold}r{/bold}: refresh imediato  •  " +
      "{bold}p{/bold}: pausa/play  •  " +
      "{bold}q/Ctrl+C{/bold}: sair",
  });
  return { box };
}

module.exports = {
  createHeader,
  createCampaignsPanel,
  createAgentsPanel,
  createCallsPanel,
  createPacingPanel,
  createFooter,
};
