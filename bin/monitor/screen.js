/**
 * Layout do monitor: cria a screen blessed e organiza os 4 painéis + header + footer.
 *
 * Estrutura visual (terminal 100x30 mínimo recomendado):
 *
 *   ┌──────────────────────────────── HEADER ───────────────────────────────┐
 *   │                                                                        │
 *   ├──────────────────────────────── CAMPANHAS ────────────────────────────┤
 *   │                                                                        │
 *   │                                                                        │
 *   ├────────────────────────────┬───────────────────────────────────────────┤
 *   │           AGENTES          │              CHAMADAS                     │
 *   │                            │                                           │
 *   │                            │                                           │
 *   ├────────────────────────────┴───────────────────────────────────────────┤
 *   │                              PACING                                    │
 *   ├──────────────────────────────── FOOTER ───────────────────────────────┤
 *   └────────────────────────────────────────────────────────────────────────┘
 *
 * Navegação:
 *   - Tab / Shift-Tab: ciclar foco entre painéis interativos
 *   - Enter: zoom (painel em focus ocupa quase a tela inteira)
 *   - Esc: sai do zoom
 *   - q / Ctrl+C: encerra
 *
 * Render é feito UMA VEZ por ciclo (em monitor.js), depois de chamar update() em todos
 * os painéis. Evita flicker e race em redraws parciais.
 */
const blessed = require("blessed");
const {
  createHeader,
  createCampaignsPanel,
  createAgentsPanel,
  createCallsPanel,
  createPacingPanel,
  createFooter,
} = require("./panels");

function buildScreen() {
  const screen = blessed.screen({
    smartCSR: true,
    title: "ez-call-dialer monitor",
    autoPadding: true,
    fullUnicode: true,
  });

  // Geometria calculada em linhas absolutas baseada na altura do terminal.
  // blessed tem comportamento bugado com strings aritméticas tipo "30%+1" em
  // algumas versões — usar números resolve. Recalculamos no resize (abaixo).
  function dims() {
    const rows = screen.height || 30;
    const cols = screen.width  || 100;
    // header(1) + campaigns(8) + meio(rows-15) + pacing(5) + footer(1) ≈ rows
    const headerH    = 1;
    const campaignsH = Math.max(6, Math.floor(rows * 0.25));
    const pacingH    = Math.max(4, Math.floor(rows * 0.18));
    const footerH    = 1;
    const middleH    = Math.max(6, rows - headerH - campaignsH - pacingH - footerH);
    const leftW      = Math.floor(cols * 0.4);
    return {
      headerTop: 0, headerH,
      campaignsTop: headerH, campaignsH,
      middleTop: headerH + campaignsH, middleH,
      leftW,
      rightW: cols - leftW,
      pacingTop: headerH + campaignsH + middleH, pacingH,
      footerTop: rows - footerH, footerH,
      cols,
    };
  }

  const d = dims();
  const header     = createHeader        ({ top: d.headerTop,    left: 0,       width: "100%",  height: d.headerH });
  const campaigns  = createCampaignsPanel({ top: d.campaignsTop, left: 0,       width: "100%",  height: d.campaignsH });
  const agents     = createAgentsPanel   ({ top: d.middleTop,    left: 0,       width: d.leftW, height: d.middleH });
  const calls      = createCallsPanel    ({ top: d.middleTop,    left: d.leftW, width: d.rightW, height: d.middleH });
  const pacing     = createPacingPanel   ({ top: d.pacingTop,    left: 0,       width: "100%",  height: d.pacingH });
  const footer     = createFooter        ({ top: d.footerTop,    left: 0,       width: "100%",  height: d.footerH });

  screen.append(header.box);
  screen.append(campaigns.box);
  screen.append(agents.box);
  screen.append(calls.box);
  screen.append(pacing.box);
  screen.append(footer.box);

  // Painéis interativos para o Tab ciclar
  const interactivePanels = [campaigns.box, agents.box, calls.box, pacing.box];
  let focusIdx = 0;
  interactivePanels[0].focus();

  function cycleFocus(delta) {
    focusIdx = (focusIdx + delta + interactivePanels.length) % interactivePanels.length;
    interactivePanels[focusIdx].focus();
    screen.render();
  }

  screen.key(["tab"], () => cycleFocus(+1));
  screen.key(["S-tab"], () => cycleFocus(-1));
  screen.key(["left"],  () => cycleFocus(-1));
  screen.key(["right"], () => cycleFocus(+1));

  // Zoom: salva geometria, deixa o painel ocupar quase tudo, Esc restaura.
  let zoomed = null;
  const savedGeometry = new Map(); // Map<box, {top,left,width,height}>

  function zoomIn(box) {
    if (zoomed) return; // já em zoom
    // Salva geometrias atuais de todos os painéis principais
    for (const b of interactivePanels) {
      savedGeometry.set(b, { top: b.top, left: b.left, width: b.width, height: b.height });
    }
    // Esconde os outros, expande o focado
    for (const b of interactivePanels) {
      if (b === box) {
        b.top = 1;
        b.left = 0;
        b.width = "100%";
        b.height = "100%-2";
      } else {
        b.hide();
      }
    }
    zoomed = box;
    screen.render();
  }

  function zoomOut() {
    if (!zoomed) return;
    for (const b of interactivePanels) {
      const g = savedGeometry.get(b);
      if (g) {
        b.top = g.top;
        b.left = g.left;
        b.width = g.width;
        b.height = g.height;
      }
      b.show();
    }
    zoomed = null;
    savedGeometry.clear();
    screen.render();
  }

  screen.key(["enter"], () => zoomIn(interactivePanels[focusIdx]));
  screen.key(["escape"], () => zoomOut());

  // Anexa labels DEPOIS do primeiro render — workaround para um bug do blessed em que
  // passar `label` no construtor de listtable/box crasha em `_getShrinkContent` (o sub-Box
  // do label é criado em modo shrink sem `_clines` populados). Vide comentário em panels.js.
  const allBoxesWithLabel = [campaigns.box, agents.box, calls.box, pacing.box];
  function applyPendingLabels() {
    for (const b of allBoxesWithLabel) {
      if (b._pendingLabel) {
        b.setLabel(b._pendingLabel);
        b._pendingLabel = null;
      }
    }
  }

  // Recalcula geometria no resize do terminal
  screen.on("resize", () => {
    const r = dims();
    header.box.top     = r.headerTop;    header.box.height    = r.headerH;
    campaigns.box.top  = r.campaignsTop; campaigns.box.height = r.campaignsH;
    agents.box.top     = r.middleTop;    agents.box.height    = r.middleH;     agents.box.width = r.leftW;
    calls.box.top      = r.middleTop;    calls.box.height     = r.middleH;     calls.box.left   = r.leftW; calls.box.width = r.rightW;
    pacing.box.top     = r.pacingTop;    pacing.box.height    = r.pacingH;
    footer.box.top     = r.footerTop;    footer.box.height    = r.footerH;
    screen.render();
  });

  return {
    screen,
    header,
    campaigns,
    agents,
    calls,
    pacing,
    footer,
    applyPendingLabels, // chamado por monitor.js depois do primeiro screen.render()
  };
}

module.exports = { buildScreen };
