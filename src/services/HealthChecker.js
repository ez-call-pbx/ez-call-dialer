/**
 * HealthChecker — usado pelo endpoint GET /health.
 *
 * Olha o estado dos clientes (AMI/Redis/MySQL) e dos services em memória. NÃO faz
 * I/O agressivo aqui (sem PING de teste): apenas inspeciona flags já mantidas pelos
 * clientes. Isso garante que /health responda em milissegundos mesmo se o Redis estiver
 * pesado.
 *
 * Retorna objeto com `healthy: boolean` (todas as deps OK) + detalhes.
 */
class HealthChecker {
  constructor({ amiClient, redisClient, dbClient, agentStateService, callTracker, pendingDials, startedAt }) {
    this.amiClient = amiClient;
    this.redisClient = redisClient;
    this.dbClient = dbClient;
    this.agentStateService = agentStateService;
    this.callTracker = callTracker;
    this.pendingDials = pendingDials;
    this.startedAt = startedAt || Date.now();
  }

  async check() {
    const ami = this._amiHealth();
    const redis = this._redisHealth();
    const mysql = this._mysqlHealth();
    const healthy = ami.connected && redis.connected && mysql.connected;

    return {
      healthy,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      deps: { ami, redis, mysql },
      stats: this._statsSummary(),
    };
  }

  _amiHealth() {
    // AmiClient não tem `connected` formal — checamos pela existência de `this.ami`
    // e pela flag `isReconnecting`. Se está reconectando, consideramos desconectado.
    const a = this.amiClient;
    const connected = !!a?.ami && !a?.isReconnecting;
    return {
      connected,
      reconnecting: !!a?.isReconnecting,
      reconnectAttempts: a?.reconnectAttempts || 0,
    };
  }

  _redisHealth() {
    const r = this.redisClient;
    const connected = !!r?.isConnected && !!r?.data?.isOpen;
    return { connected };
  }

  _mysqlHealth() {
    const d = this.dbClient;
    // Sequelize não expõe "connected" — usamos a presença da instância como proxy
    const connected = !!d?.sequelize;
    return { connected };
  }

  _statsSummary() {
    return {
      agents: this.agentStateService?.snapshot() || null,
      calls: this.callTracker?.snapshot() || null,
      pendingDials: this._countPendingDials(),
    };
  }

  _countPendingDials() {
    const p = this.pendingDials;
    if (!p?.byCampaign) return 0;
    let total = 0;
    for (const m of p.byCampaign.values()) total += m.size;
    return total;
  }
}

module.exports = HealthChecker;
