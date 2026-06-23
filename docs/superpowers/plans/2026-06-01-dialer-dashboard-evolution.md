# Dashboard `/dialer` — Evolução (A: sparkline · B: discagens/hora · D: agentes por estado)

> Enriquecer o `DiscadorDashboard` (`/dialer`, `ez-call-frontend/src/views/DiscadorDashboard.tsx`) sem mexer na listagem `/dialer/campanhas`. 3 melhorias escolhidas: **A** sparkline ao vivo (frontend puro), **B** gráfico discagens×atendidas por hora (backend leve), **D** donut agentes por estado (backend mínimo). recharts + paleta canônica (`ez-call-frontend/docs/CHART_COLORS.md`).

**Fonte de verdade dos dados:** `/dialer/overview` (`DialerDashboardController::overview`, PHP 7.4) que já lê `dialer_campaign_call_attempts` + snapshot Redis `dialer:debug:snapshot`. Tipo no front: `DialerDashboard` em `src/types/dialer.ts`.

---

## Camada 1 — Backend PHP (`DialerDashboardController::overview`)

**File:** `ez-call-api/App/Controller/DialerDashboardController.php`. PHP 7.4 (sem sintaxe 8.x). WHERE sargável (sem `whereDate`).

### B) Série por hora (hoje) — sobre `dialer_campaign_call_attempts`
- [ ] Adicionar query (reusa `$todayStart`/`$tomorrow` já existentes):
```php
$hourlyRows = DialerCampaignCallAttempt::query()
  ->where('started_at', '>=', $todayStart)
  ->where('started_at', '<', $tomorrow)
  ->selectRaw('HOUR(started_at) AS hora, COUNT(*) AS dialed, SUM(CASE WHEN answered_at IS NOT NULL THEN 1 ELSE 0 END) AS answered')
  ->groupBy(DB::raw('HOUR(started_at)'))
  ->get();
// normalizar para 0..23 preenchendo horas faltantes com 0
$hourly = [];
for ($h = 0; $h < 24; $h++) { $hourly[$h] = ['hour' => $h, 'dialed' => 0, 'answered' => 0]; }
foreach ($hourlyRows as $r) { $hourly[(int)$r->hora] = ['hour' => (int)$r->hora, 'dialed' => (int)$r->dialed, 'answered' => (int)$r->answered]; }
$hourly = array_values($hourly);
```
- [ ] Incluir `'hourly' => $hourly` no array de resposta (top-level, ao lado de `global`/`campaigns`).

### D) Agentes por estado — do snapshot já lido
- [ ] Após `$snapshot = $this->readDialerSnapshot();`, agregar:
```php
$agentsByState = ['IDLE' => 0, 'PAUSED' => 0, 'LOCKED' => 0, 'OFFLINE' => 0];
if ($snapshot) {
  foreach (($snapshot['agents'] ?? []) as $a) {
    $st = $a['state'] ?? 'OFFLINE';
    if ($st === 'IDLE') $agentsByState['IDLE']++;
    elseif ($st === 'PAUSED') $agentsByState['PAUSED']++;
    elseif ($st === 'PAUSED_LOCKED' || $st === 'LOGIN_LOCKED') $agentsByState['LOCKED']++;
    else $agentsByState['OFFLINE']++;
  }
}
```
- [ ] Incluir `'agentsByState' => $agentsByState` dentro de `global`.
- **Nota:** o snapshot só conhece ramais logados/rastreados pelo dialer; OFFLINE tende a ser baixo/zero (esperado).

### Verificação backend
- [ ] `php -l` no controller → sem erro.
- [ ] `GET /dialer/overview` (autenticado) devolve `hourly[]` (24 itens) + `global.agentsByState`. (Se servir código stale: `docker restart ez-call-api`.)

---

## Camada 2 — Tipos + Frontend

### Tipos (`ez-call-frontend/src/types/dialer.ts`)
- [ ] Em `DialerDashboard.global`, adicionar `agentsByState: { IDLE: number; PAUSED: number; LOCKED: number; OFFLINE: number };`
- [ ] Em `DialerDashboard`, adicionar `hourly: Array<{ hour: number; dialed: number; answered: number }>;`

### Componentes de gráfico — **REUSAR catalogados antes de criar**
- [ ] ANTES de criar: checar `ez-call-frontend/docs/CHART_COLORS.md` + procurar componentes existentes (`DonutSummary`, `realtime-line-chart`, `TemporalCallChart`, `daily-summary` — ver memória `reference_chart_styles_canonical`). Reusar onde encaixar; senão, criar seguindo o mesmo padrão (recharts + tokens semânticos: Atendidas=verde/`answered`, Discagens/Outbound=teal, etc.).

### A) Sparkline ao vivo (frontend puro) — `DiscadorDashboard.tsx`
- [ ] Buffer rolante em estado: a cada novo `data` do poll (5s), empurrar `{ t, callsInProgress: global.callsInProgressTotal, agentsAvailable: global.agentsAvailableTotal }` num array mantido em `useRef`+`useState`, cap ~60 amostras (~5min). Resetar se a aba ficar oculta (o hook já tem `enabled`).
- [ ] Renderizar uma mini `LineChart` (recharts) sem eixos pesados (sparkline) — "Chamadas em curso / Agentes livres (últimos ~5 min)". Reusar `realtime-line-chart` se servir.
- [ ] **Cuidado de invariante:** componente em `src/components/**` que usa hook precisa de `"use client"` (a view já é client; se criar componente novo, marcar). Ver memória `feedback_use_client_catalog_invariant`.

### B) Discagens × Atendidas por hora — `DiscadorDashboard.tsx`
- [ ] `AreaChart`/`BarChart` recharts de `data.hourly` (eixo X = hora 0–23, séries `dialed` e `answered`). Cores: Discagens=teal/outbound, Atendidas=verde/`answered` (CHART_COLORS).

### D) Agentes por estado — `DiscadorDashboard.tsx`
- [ ] Donut (`DonutSummary` ou `PieChart`) de `data.global.agentsByState` (IDLE/PAUSED/LOCKED/OFFLINE). Cores semânticas (IDLE=verde, PAUSED=laranja/`attention`, LOCKED=vermelho, OFFLINE=cinza). Esconder fatias zero ou mostrar legenda com 0.

### Layout
- [ ] Encaixar os 3 na grade do dashboard sem quebrar os 4 KPIs nem a lista de campanhas. Sugestão: faixa de gráficos (B largo + D donut lado a lado) abaixo dos KPIs; A como sparkline compacto junto/within do KPI "Chamadas em curso". Ajuste fino via Playwright.

### Verificação frontend
- [ ] `cd ez-call-frontend && npx tsc --noEmit` → 0 erros.
- [ ] Playwright em `localhost:88/dialer`: KPIs + sparkline pulsando + gráfico por hora + donut de agentes; sem regressão na lista de campanhas em operação.

---

## Riscos / notas
- B usa `started_at` (momento da discagem) p/ "discagens" e `answered_at IS NOT NULL` p/ "atendidas" — janela = hoje, set pequeno, sem índice novo.
- D depende do snapshot (Redis): se `snapshotAvailable=false` (dialer parado), `agentsByState` vem zerado — o donut deve degradar bem (estado vazio).
- A é client-side: o histórico zera ao recarregar a página (esperado — é "últimos ~5min ao vivo", não série persistida).
- Nada de migration. Nada no `ez-call-dialer` Node (o snapshot já expõe `agents[].state`). Só PHP (overview) + frontend.
