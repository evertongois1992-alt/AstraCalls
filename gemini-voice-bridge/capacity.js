// Controle de quantas ligações rodam ao mesmo tempo. Testado em capacity.test.js.
export function createCapacity(max, digits = (v) => String(v || "").replace(/\D/g, "")) {
  const limit = Math.max(1, Number(max) || 5);
  const state = { active: new Map(), pendingOutbound: new Map(), pendingIncoming: new Set(), reserved: 0 };
  const inUse = () => state.active.size + state.pendingOutbound.size + state.pendingIncoming.size + state.reserved;
  return {
    limit, state, inUse,
    hasFreeSlot: () => inUse() < limit,
    phoneBusy(number) {
      const n = digits(number);
      for (const m of state.pendingOutbound.values()) if (digits(m.phone) === n) return true;
      for (const s of state.active.values()) if (digits(s.callState?.meta?.phone) === n) return true;
      return false;
    },
    // Reserva uma vaga enquanto a ligação está sendo discada (evita passar do limite com cliques ao mesmo tempo).
    reserve() { if (inUse() >= limit) return false; state.reserved++; return true; },
    release() { state.reserved = Math.max(0, state.reserved - 1); }
  };
}
